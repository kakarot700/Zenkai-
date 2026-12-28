import React, { useEffect, useId, useRef } from "react";
import { BsX } from "react-icons/bs";
import { useAnimatedPresence } from "@/hooks/useAnimatedPresence";
import useFocusTrap from "@/hooks/useFocusTrap";
import { cn } from "@/utils/cn";

interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}

/**
 * The watch page's secondary surface: a bottom sheet on phones, a centred
 * dialog from `sm` up.
 *
 * It is rendered in a native <dialog> with `showModal()`. That matters for the
 * material: a modal dialog is its own backdrop root, so its glass samples the
 * page behind it even when it is launched from inside the floating glass nav —
 * nesting it in the tab bar produced a see-through panel. The native element
 * also gives the scrim, the focus trap and Escape for free.
 *
 * Where `backdrop-filter` is unavailable (older engines, forced colours), the
 * same glass is backed by a dark tinted fill that is sampled from the page
 * scrim, so the sheet stays legible instead of dissolving into the artwork.
 */
const Sheet: React.FC<SheetProps> = ({
  open,
  onClose,
  title,
  eyebrow,
  icon,
  children,
  footer,
  className,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { mounted, closing } = useAnimatedPresence(open, 200);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    let restore: HTMLElement | null = null;
    if (mounted && !dialog.open) {
      restore = document.activeElement as HTMLElement | null;
      dialog.showModal();
    } else if (!mounted && dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
      restore?.focus?.({ preventScroll: true });
    };
  }, [mounted]);

  useEffect(() => {
    if (!mounted) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [mounted]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-state={closing ? "closing" : open ? "open" : undefined}
      className="liquid-dialog-root"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {mounted && (
        <div
          ref={trapRef}
          tabIndex={-1}
          data-state={closing ? "closing" : "open"}
          className={cn(
            "glass-strong liquid-light liquid-sheet outline-none focus:outline-none focus-visible:outline-none",
            className
          )}
        >
          <span className="liquid-sheet__grip" aria-hidden="true" />

          <header className="liquid-sheet__head">
            {icon}
            <div className="min-w-0 flex-1">
              {eyebrow && <p className="liquid-sheet__eyebrow">{eyebrow}</p>}
              <h2 id={titleId} className="liquid-sheet__title">
                {title}
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.055] text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
            >
              <BsX size={19} />
            </button>
          </header>

          <div className="liquid-surface-scroll light-scroll liquid-sheet__body">{children}</div>

          {footer && <div className="liquid-sheet__footer">{footer}</div>}
        </div>
      )}
    </dialog>
  );
};

export default Sheet;
