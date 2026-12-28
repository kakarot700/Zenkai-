import { useEffect, useState } from "react";

export interface AnimatedPresenceState {
  mounted: boolean;
  stage: "enter" | "entered" | "exit";
  closing: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Keeps a modal, sheet, or popover mounted briefly after `open` transitions to
 * `false` so compositor-only exit animations can complete cleanly.
 * Honors `prefers-reduced-motion: reduce` by unmounting immediately (0ms).
 */
export function useAnimatedPresence(
  open: boolean,
  exitDurationMs = 200
): AnimatedPresenceState {
  const [mounted, setMounted] = useState(open);
  const [stage, setStage] = useState<"enter" | "entered" | "exit">(
    open ? "entered" : "exit"
  );

  useEffect(() => {
    if (open) {
      setMounted(true);
      setStage("enter");
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        setStage("entered");
        return;
      }
      const rafId = window.requestAnimationFrame(() => {
        setStage("entered");
      });
      return () => window.cancelAnimationFrame(rafId);
    }

    if (!mounted) {
      setStage("exit");
      return;
    }

    const duration = prefersReducedMotion() ? 0 : Math.max(0, exitDurationMs);
    if (duration === 0) {
      setStage("exit");
      setMounted(false);
      return;
    }

    setStage("exit");
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, duration);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitDurationMs]);

  return {
    mounted,
    stage,
    closing: !open && mounted,
  };
}

export default useAnimatedPresence;
