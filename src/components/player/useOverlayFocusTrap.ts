import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return el.getClientRects().length > 0;
  });
}

function restoreTriggerFocus(
  trigger: HTMLElement | null,
  fallbackFocusRef?: RefObject<HTMLElement | null>
) {
  if (
    trigger &&
    trigger.isConnected &&
    trigger !== document.body &&
    trigger !== document.documentElement
  ) {
    trigger.focus({ preventScroll: true });
    return;
  }
  fallbackFocusRef?.current?.focus({ preventScroll: true });
}

export interface UseOverlayFocusTrapOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /** Change this value when switching views inside an already-open overlay (e.g. menu sub-panels). */
  contentKey?: string | null;
}

/**
 * Manages focus-on-open, Tab focus trapping, and trigger focus restoration
 * (falling back to the player container if the trigger element unmounted).
 */
export function useOverlayFocusTrap({
  open,
  containerRef,
  fallbackFocusRef,
  contentKey,
}: UseOverlayFocusTrapOptions): void {
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // Track open -> close transitions and save/restore trigger focus.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const trigger = triggerRef.current;
      triggerRef.current = null;
      restoreTriggerFocus(trigger, fallbackFocusRef);
    }
  }, [open, fallbackFocusRef]);

  // Restore focus if the component unmounts while the overlay is still open.
  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const trigger = triggerRef.current;
        triggerRef.current = null;
        restoreTriggerFocus(trigger, fallbackFocusRef);
      }
    };
  }, [fallbackFocusRef]);

  // Move focus into the overlay on open (and on sub-panel switch) and trap Tab.
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const focusables = getFocusableElements(container);
    const active = document.activeElement;
    if (!active || !container.contains(active)) {
      (focusables[0] ?? container).focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const currentContainer = containerRef.current;
      if (!currentContainer) return;
      const items = getFocusableElements(currentContainer);
      if (items.length === 0) {
        event.preventDefault();
        currentContainer.focus({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const activeEl = document.activeElement;

      if (event.shiftKey) {
        if (activeEl === first || !currentContainer.contains(activeEl)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (activeEl === last || !currentContainer.contains(activeEl)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    container.addEventListener("keydown", onKeyDown);
    return () => container.removeEventListener("keydown", onKeyDown);
  }, [open, containerRef, contentKey]);
}
