// ─────────────────────────────────────────────────────────────
//  Batch / Season Download Queue Control
//
//  Renders "Download Next 5 Unwatched" and "Download Season"
//  buttons plus inline queue progress feedback for AnimeDetail
//  and EpisodePicker.
// ─────────────────────────────────────────────────────────────

import { useMemo } from "react";
import { Link } from "react-router-dom";
import { BsCloudArrowDown, BsCollectionPlay, BsX } from "react-icons/bs";
import {
  enqueueBatchDownload,
  selectNextUnwatchedEpisodes,
  selectSeasonUnwatchedEpisodes,
  useBatchDownloadQueue,
} from "@/lib/batchDownloadQueue";
import usePlayerSettings from "@/lib/playerSettings";
import useToasts from "@/lib/toast";
import type { StreamLang } from "@/server/stream";

export interface BatchDownloadControlProps {
  showId: string;
  title: string;
  poster?: string | null;
  episodes: readonly number[];
  watched: ReadonlySet<number>;
  lang: StreamLang;
  ids: { malId: number | null; aniListId: number | null };
  compact?: boolean;
}

export default function BatchDownloadControl({
  showId,
  title,
  poster,
  episodes,
  watched,
  lang,
  ids,
  compact = false,
}: BatchDownloadControlProps) {
  const push = useToasts((s) => s.push);
  const speedMode = usePlayerSettings((s) => s.downloads.speedMode);
  const items = useBatchDownloadQueue((s) => s.items);
  const clearAll = useBatchDownloadQueue((s) => s.clearAll);

  const nextFive = useMemo(
    () => selectNextUnwatchedEpisodes(episodes, watched, 5),
    [episodes, watched]
  );
  const seasonUnwatched = useMemo(
    () => selectSeasonUnwatchedEpisodes(episodes, watched, 50),
    [episodes, watched]
  );

  const showItems = useMemo(
    () => items.filter((item) => item.showId === showId),
    [items, showId]
  );
  const activeCount = showItems.filter(
    (item) => item.status === "queued" || item.status === "downloading"
  ).length;
  const completedCount = showItems.filter((item) => item.status === "completed").length;

  if (episodes.length === 0) return null;

  const queueEpisodes = (targetEps: number[], label: string) => {
    if (targetEps.length === 0) {
      push("All episodes are already watched", "info");
      return;
    }
    const added = enqueueBatchDownload({
      showId,
      title,
      poster: poster ?? null,
      episodes: targetEps,
      lang,
      ids,
      speedMode,
    });
    if (added > 0) {
      push(`Queued ${added} episode${added === 1 ? "" : "s"}`, "success", {
        detail: `${label} · Open Offline Vault (/downloads) to monitor progress.`,
      });
    } else {
      push("Those episodes are already in the download queue", "info");
    }
  };

  return (
    <div
      data-testid="batch-download-control"
      className={`flex flex-wrap items-center gap-2 ${compact ? "" : "mb-3"}`}
    >
      <button
        type="button"
        data-testid="download-next-5-btn"
        disabled={nextFive.length === 0}
        onClick={() => queueEpisodes(nextFive, `Next ${nextFive.length} unwatched`)}
        className="glass press inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold text-white/90 transition hover:bg-white/15 disabled:opacity-45"
      >
        <BsCloudArrowDown size={13} />
        Download Next {Math.min(5, Math.max(1, nextFive.length))} Unwatched
      </button>

      {!compact && seasonUnwatched.length > 5 && (
        <button
          type="button"
          data-testid="download-season-btn"
          onClick={() => queueEpisodes(seasonUnwatched, `Season (${seasonUnwatched.length} eps)`)}
          className="press inline-flex h-8 items-center gap-1.5 rounded-full bg-white/[0.06] px-3 text-[11.5px] font-semibold text-white/80 transition hover:bg-white/12 hover:text-white"
        >
          <BsCollectionPlay size={12} />
          Download Season ({seasonUnwatched.length})
        </button>
      )}

      {showItems.length > 0 && (
        <div
          data-testid="batch-queue-pill"
          className="inline-flex items-center gap-2 rounded-full border border-white/12 bg-white/[0.05] px-3 py-1 text-[11px] text-white/80"
        >
          <span className="tnum">
            {activeCount > 0
              ? `Queue: ${completedCount}/${showItems.length} done (${activeCount} pending)`
              : `Queued batch done (${completedCount}/${showItems.length})`}
          </span>
          <Link
            to="/downloads"
            className="font-semibold text-[var(--accent)] hover:underline"
          >
            Vault
          </Link>
          <button
            type="button"
            aria-label="Clear download queue"
            onClick={clearAll}
            className="rounded-full p-0.5 text-white/55 hover:bg-white/10 hover:text-white"
          >
            <BsX size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
