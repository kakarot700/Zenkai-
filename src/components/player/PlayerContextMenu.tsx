import { memo, useRef, type RefObject } from "react";
import {
  BsArrowRepeat,
  BsBarChartLine,
  BsBrightnessAltHigh,
  BsCheck2,
  BsKeyboard,
  BsLink45Deg,
  BsPip,
} from "react-icons/bs";
import { PlayerClockTimestamp } from "@/components/player/PlayerClock";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";

export interface PlayerContextMenuProps {
  x: number;
  y: number;
  clockStore: PlaybackClockStore;
  loopVideo: boolean;
  effectiveAmbient: boolean;
  pipSupported: boolean;
  showStats: boolean;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onToggleLoopVideo: () => void;
  onCopyShareUrl: (withTime: boolean) => void;
  onToggleAmbient: () => void;
  onTogglePip: () => void;
  onToggleStats: () => void;
  onShowShortcuts: () => void;
  onClose: () => void;
}

const PlayerContextMenu = memo(function PlayerContextMenu({
  x,
  y,
  clockStore,
  loopVideo,
  effectiveAmbient,
  pipSupported,
  showStats,
  fallbackFocusRef,
  onToggleLoopVideo,
  onCopyShareUrl,
  onToggleAmbient,
  onTogglePip,
  onToggleStats,
  onShowShortcuts,
  onClose,
}: PlayerContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  useOverlayFocusTrap({
    open: true,
    containerRef: menuRef,
    fallbackFocusRef,
  });

  return (
    <div
      ref={menuRef}
      tabIndex={-1}
      role="menu"
      data-testid="player-context-menu"
      data-player-overlay="true"
      onClick={(e) => e.stopPropagation()}
      style={{ left: `${x}px`, top: `${y}px` }}
      className="glass-strong liquid-player-menu absolute z-[55] max-h-[calc(100%-20px)] w-[218px] overflow-y-auto rounded-2xl p-1.5 text-[12px] font-medium text-[var(--ink)] shadow-[0_20px_50px_rgba(0,0,0,0.78)]"
    >
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={loopVideo}
        onClick={() => {
          onToggleLoopVideo();
          onClose();
        }}
        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <span className="flex items-center gap-2">
          <BsArrowRepeat size={13} className="text-white/75" />
          Loop video
        </span>
        {loopVideo && <BsCheck2 size={14} className="text-[var(--accent)]" />}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => onCopyShareUrl(false)}
        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <BsLink45Deg size={14} className="text-white/75" />
        Copy episode URL
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => onCopyShareUrl(true)}
        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <BsLink45Deg size={14} className="text-[var(--accent)]" />
        Copy URL at <PlayerClockTimestamp clockStore={clockStore} />
      </button>
      <div className="my-1 h-px bg-white/10" />
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={effectiveAmbient}
        onClick={() => {
          onToggleAmbient();
          onClose();
        }}
        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <span className="flex items-center gap-2">
          <BsBrightnessAltHigh size={14} className="text-white/75" />
          Ambient mode
        </span>
        {effectiveAmbient && <BsCheck2 size={14} className="text-[var(--accent)]" />}
      </button>
      {pipSupported && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onTogglePip();
            onClose();
          }}
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
        >
          <BsPip size={13} className="text-white/75" />
          Picture-in-Picture
        </button>
      )}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={showStats}
        onClick={() => {
          onToggleStats();
          onClose();
        }}
        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <span className="flex items-center gap-2">
          <BsBarChartLine size={13} className="text-white/75" />
          Stats for nerds
        </span>
        {showStats && <BsCheck2 size={14} className="text-[var(--accent)]" />}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onShowShortcuts();
          onClose();
        }}
        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
      >
        <BsKeyboard size={13} className="text-white/75" />
        Keyboard shortcuts
      </button>
    </div>
  );
});

export default PlayerContextMenu;
