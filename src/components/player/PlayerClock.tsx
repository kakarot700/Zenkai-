import { memo, useCallback, useState, useSyncExternalStore } from "react";
import { BsChevronRight } from "react-icons/bs";
import { formatClock } from "@/lib/clip";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";
import { findChapterAt, type PlayerChapter } from "@/lib/youtubePlayerLogic";

export interface PlayerClockReadoutProps {
  clockStore: PlaybackClockStore;
  duration: number;
}

export const PlayerClockReadout = memo(function PlayerClockReadout({
  clockStore,
  duration,
}: PlayerClockReadoutProps) {
  const currentTime = useSyncExternalStore(clockStore.subscribeTime, clockStore.getCurrentTime);
  const [showRemaining, setShowRemaining] = useState(false);

  return (
    <button
      type="button"
      onClick={() => setShowRemaining((v) => !v)}
      aria-label="Toggle remaining time display"
      title="Click to toggle remaining time"
      className="tnum hidden min-w-0 shrink items-center whitespace-nowrap rounded-full px-1 py-2 text-[10px] font-medium text-white/80 transition hover:bg-white/10 hover:text-white @[380px]:inline-flex @[520px]:ml-1 @[520px]:px-2 @[520px]:text-[12px]"
    >
      <span className="font-semibold text-white">{formatClock(currentTime)}</span>
      <span className="hidden @[420px]:inline">
        <span className="mx-0.5 text-white/40 @[520px]:mx-1">/</span>
        <span>
          {showRemaining && duration > currentTime
            ? `−${formatClock(duration - currentTime)}`
            : formatClock(duration)}
        </span>
      </span>
    </button>
  );
});

export interface PlayerChapterPillProps {
  clockStore: PlaybackClockStore;
  chapters: readonly PlayerChapter[];
  onToggleChaptersMenu: () => void;
}

export const PlayerChapterPill = memo(function PlayerChapterPill({
  clockStore,
  chapters,
  onToggleChaptersMenu,
}: PlayerChapterPillProps) {
  const getActiveChapter = useCallback(
    () => findChapterAt(chapters, clockStore.getCurrentTime()),
    [chapters, clockStore]
  );
  const activeChapter = useSyncExternalStore(clockStore.subscribeTime, getActiveChapter);

  if (!activeChapter || chapters.length === 0) return null;

  return (
    <button
      type="button"
      onClick={onToggleChaptersMenu}
      aria-label={`Chapter: ${activeChapter.label}`}
      className="press hidden max-w-[140px] items-center gap-0.5 truncate rounded-full px-2 py-1 text-[11.5px] font-semibold text-white/80 transition hover:bg-white/12 hover:text-white @[940px]:inline-flex"
    >
      <span className="text-white/35">·</span>
      <span className="truncate">{activeChapter.label}</span>
      <BsChevronRight size={10} className="shrink-0 opacity-65" />
    </button>
  );
});

export const PlayerClockTimestamp = memo(function PlayerClockTimestamp({
  clockStore,
}: {
  clockStore: PlaybackClockStore;
}) {
  const currentTime = useSyncExternalStore(clockStore.subscribeTime, clockStore.getCurrentTime);
  return <>{formatClock(currentTime)}</>;
});
