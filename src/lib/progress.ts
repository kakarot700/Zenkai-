// ─────────────────────────────────────────────────────────────
//  The two numbers a slow download owes the person watching it.
//
//  A whole episode is bandwidth-bound: minutes of waiting that no
//  code can remove. What can be removed is the *guessing* — so the
//  sheet shows how fast the bytes are arriving and how much longer,
//  measured from the bytes themselves rather than assumed.
// ─────────────────────────────────────────────────────────────

import type { EpisodeStage } from "./episodeDownload";

export interface JobProgress {
  stage: EpisodeStage;
  percent: number | null;
  done?: number;
  total?: number;
  bytes?: number;
  /** bytes per second */
  speed?: number | null;
  /** seconds left */
  eta?: number | null;
}

/** A rate needs a moment to mean anything: one segment is not a speed. */
export const rate = (bytes: number, seconds: number): number | null =>
  seconds > 0.5 && bytes > 0 ? bytes / seconds : null;

/** Time left, from the same elapsed time and the fraction done. */
export const remaining = (percent: number | null, seconds: number): number | null =>
  percent !== null && percent > 1 ? Math.round(((100 - percent) / percent) * seconds) : null;

/** Bytes the way a download is judged: KB, MB, GB — never "0.0 MB". */
export const formatBytes = (value: number): string => {
  if (!value) return "0 MB";
  if (value < 1024) return `${value} B`;
  const kb = value / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
};

const clock = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, "0")}`;
};

/** The line under the progress bar: what is happening, and how long it took. */
export function progressText(job: JobProgress): string {
  if (job.stage === "paused") {
    return job.total
      ? `Waiting for connection… (${job.done ?? 0} of ${job.total} segments)`
      : "Waiting for connection…";
  }
  if (job.stage === "downloading" && job.total) {
    return [
      `${job.done ?? 0} of ${job.total} segments`,
      `${formatBytes(job.bytes ?? 0)} downloaded`,
      job.speed ? `${formatBytes(job.speed)}/s` : null,
      job.eta && job.eta > 0 ? `~${clock(job.eta)} left` : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (job.stage === "saving" && job.total) {
    return `Building the file from ${job.total} segments · ${formatBytes(job.bytes ?? 0)}`;
  }
  if (job.stage === "preparing") return "Picking the rendition and reading the playlist…";
  return "Asking the player for its stream…";
}
