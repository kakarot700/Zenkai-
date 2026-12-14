import React, { useEffect, useRef } from "react";

/**
 * GPU-composited reading progress bar driven directly via transform: scaleX()
 * so scrolling never triggers React re-renders or layout recalculation.
 */
const ScrollProgressBar: React.FC = () => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = document.documentElement;
      const max = el.scrollHeight - el.clientHeight;
      const progress = max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0;
      const wrap = wrapRef.current;
      const bar = barRef.current;
      if (!wrap || !bar) return;
      if (progress <= 0.001) {
        wrap.style.opacity = "0";
      } else {
        wrap.style.opacity = "1";
        bar.style.transform = `scaleX(${progress})`;
      }
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div
      ref={wrapRef}
      style={{ opacity: 0 }}
      className="pointer-events-none fixed inset-x-0 top-0 z-[70] h-[3px] transition-opacity duration-150"
      aria-hidden="true"
    >
      <div
        ref={barRef}
        style={{ transform: "scaleX(0)" }}
        className="h-full w-full origin-left bg-gradient-to-r from-red-700 via-red-500 to-red-600 shadow-[0_0_10px_rgba(220,38,38,0.8)] will-change-transform"
      />
    </div>
  );
};

export default ScrollProgressBar;
