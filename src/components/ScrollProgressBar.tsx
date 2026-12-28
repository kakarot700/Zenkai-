import React, { useEffect, useRef } from "react";
import { subscribeScroll } from "@/lib/scrollHub";

const SUPPORTS_SCROLL_TIMELINE =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("animation-timeline", "scroll()");

/**
 * GPU-composited reading progress bar. Uses native CSS `animation-timeline: scroll(root y)`
 * on Chromium 115+ for zero main-thread scroll work, falling back to the shared passive
 * rAF scroll hub on Chrome 64–114 / Safari / Firefox.
 */
const ScrollProgressBar: React.FC = () => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (SUPPORTS_SCROLL_TIMELINE) return;
    return subscribeScroll(({ progress }) => {
      const wrap = wrapRef.current;
      const bar = barRef.current;
      if (!wrap || !bar) return;
      if (progress <= 0.001) {
        wrap.style.opacity = "0";
      } else {
        wrap.style.opacity = "1";
        bar.style.transform = `scaleX(${progress})`;
      }
    });
  }, []);

  return (
    <div
      ref={wrapRef}
      style={SUPPORTS_SCROLL_TIMELINE ? undefined : { opacity: 0 }}
      className={`pointer-events-none fixed inset-x-0 top-0 z-[70] h-[3px] transition-opacity duration-150 ${
        SUPPORTS_SCROLL_TIMELINE ? "zenkai-scroll-progress-wrap" : ""
      }`}
      aria-hidden="true"
    >
      <div
        ref={barRef}
        style={SUPPORTS_SCROLL_TIMELINE ? undefined : { transform: "scaleX(0)" }}
        className={`h-full w-full origin-left bg-gradient-to-r from-red-700 via-red-500 to-red-600 shadow-[0_0_10px_rgba(220,38,38,0.8)] will-change-transform ${
          SUPPORTS_SCROLL_TIMELINE ? "zenkai-scroll-progress-bar" : ""
        }`}
      />
    </div>
  );
};

export default ScrollProgressBar;
