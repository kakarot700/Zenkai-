import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { resolveMenuPortalTarget } from "@/components/player/PlayerMenus";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import { buildPlayerShortcutRows } from "@/lib/playerControlsHelpers";

export interface PlayerShortcutsModalProps {
  seekStep: number;
  isFullscreen?: boolean;
  playerContainerRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

const PlayerShortcutsModal = memo(function PlayerShortcutsModal({
  seekStep,
  isFullscreen,
  playerContainerRef,
  fallbackFocusRef,
  onClose,
}: PlayerShortcutsModalProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const [, setFullscreenTick] = useState(0);

  useOverlayFocusTrap({
    open: true,
    containerRef: modalRef,
    fallbackFocusRef,
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setFullscreenTick((tick) => tick + 1);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, [isFullscreen]);

  const rows = useMemo(() => buildPlayerShortcutRows(seekStep), [seekStep]);

  if (typeof document === "undefined") return null;
  const portalTarget = resolveMenuPortalTarget(document, playerContainerRef?.current ?? null);
  if (!portalTarget) return null;
  const isScopedContainer = portalTarget !== document.body;
  const overlayPos = isScopedContainer ? "absolute inset-0" : "fixed inset-0";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Player keyboard shortcuts"
      data-player-overlay="true"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      className={`liquid-dialog-backdrop ${overlayPos} z-[95] flex items-center justify-center p-4`}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="glass-strong liquid-player-menu w-full max-w-[440px] rounded-[22px] p-4 text-[var(--ink)] shadow-2xl outline-none"
      >
        <div className="mb-3 flex items-center justify-between">
          <p className="text-[13px] font-bold text-white">Player Keyboard Shortcuts</p>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20"
          >
            Esc
          </button>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11.5px]">
          {rows.map(([k, desc]) => (
            <div key={k} className="flex items-center justify-between gap-2 py-0.5">
              <span className="text-white/70">{desc}</span>
              <kbd className="shrink-0 rounded-md bg-white/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                {k}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </div>,
    portalTarget
  );
});

export default PlayerShortcutsModal;
