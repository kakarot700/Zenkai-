import { useEffect, useState } from "react";
import { BsStars, BsX } from "react-icons/bs";
import {
  CONTEXTUAL_TIPS,
  markContextualTipSeen,
  shouldShowContextualTip,
  type ContextualTipId,
} from "@/lib/onboardingLogic";

interface ContextualTipProps {
  tipId: ContextualTipId;
  className?: string;
}

/**
 * Small, non-blocking contextual tooltip shown once when a user visits a
 * secondary section for the first time. Disappears immediately on tap.
 */
export default function ContextualTip({ tipId, className = "" }: ContextualTipProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(false);
    if (typeof window === "undefined") return;
    const show = shouldShowContextualTip({
      tipId,
      search: window.location.search,
      storage: window.localStorage,
    });
    if (!show) return;
    const timer = window.setTimeout(() => setVisible(true), 320);
    return () => window.clearTimeout(timer);
  }, [tipId]);

  if (!visible) return null;

  const spec = CONTEXTUAL_TIPS[tipId];

  const dismiss = () => {
    if (typeof window !== "undefined") {
      markContextualTipSeen(tipId, window.localStorage);
    }
    setVisible(false);
  };

  return (
    <div
      data-testid={`contextual-tip-${tipId}`}
      className={`pointer-events-none fixed inset-x-3 bottom-[88px] z-50 flex justify-center md:bottom-6 md:justify-end md:right-6 md:left-auto ${className}`}
    >
      <div
        role="status"
        onClick={dismiss}
        className="glass-strong liquid-light pointer-events-auto flex max-w-[360px] cursor-pointer items-start gap-3 rounded-[20px] px-3.5 py-3 text-left shadow-[0_18px_46px_rgba(0,0,0,0.48)] ring-1 ring-white/15 transition duration-200 hover:bg-white/[0.1] animate-[zenkaiSpotlightEnter_220ms_cubic-bezier(0.22,1,0.36,1)_both]"
      >
        <span
          aria-hidden="true"
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)]/18 text-[var(--accent)]"
        >
          <BsStars size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[12.5px] font-semibold leading-tight text-white">
            {spec.title}
          </p>
          <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--ink-soft)]">
            {spec.description}
          </p>
          <span className="mt-1 inline-block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--accent)]/90">
            Tap to dismiss
          </span>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            dismiss();
          }}
          aria-label="Dismiss tip"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
        >
          <BsX size={16} />
        </button>
      </div>
    </div>
  );
}
