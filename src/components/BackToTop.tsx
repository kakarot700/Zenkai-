import React, { useEffect, useRef, useState } from "react";
import { BsArrowUp } from "react-icons/bs";
import { subscribeScroll } from "@/lib/scrollHub";

const RADIUS = 20;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const SUPPORTS_SCROLL_TIMELINE =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("animation-timeline", "scroll()");

const BackToTop: React.FC = () => {
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(false);
  const circleRef = useRef<SVGCircleElement>(null);
  const progressRef = useRef(0);

  useEffect(() => {
    return subscribeScroll(({ scrollY, progress }) => {
      progressRef.current = progress;
      const nextVisible = scrollY > 600;
      if (nextVisible !== visibleRef.current) {
        visibleRef.current = nextVisible;
        setVisible(nextVisible);
      }
      if (!SUPPORTS_SCROLL_TIMELINE && circleRef.current) {
        circleRef.current.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - progress));
      }
    });
  }, []);

  useEffect(() => {
    if (!SUPPORTS_SCROLL_TIMELINE && visible && circleRef.current) {
      circleRef.current.style.strokeDashoffset = String(
        CIRCUMFERENCE * (1 - progressRef.current)
      );
    }
  }, [visible]);

  if (!visible) return null;

  return (
    <button
      onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
      aria-label="Back to top"
      className="back-to-top-fab press fixed bottom-24 right-4 z-40 flex h-12 w-12 items-center justify-center rounded-full glass liquid-primary text-[var(--ink)] shadow-[0_12px_34px_-12px_rgba(0,0,0,0.7)] transition-transform hover:-translate-y-1 hover:bg-white/15 md:bottom-6 md:right-6"
    >
      <svg className="absolute inset-0 h-full w-full -rotate-90" viewBox="0 0 48 48">
        <circle
          ref={circleRef}
          cx="24"
          cy="24"
          r={RADIUS}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={SUPPORTS_SCROLL_TIMELINE ? undefined : CIRCUMFERENCE * (1 - progressRef.current)}
          className={SUPPORTS_SCROLL_TIMELINE ? "zenkai-back-to-top-ring" : undefined}
        />
      </svg>
      <BsArrowUp size={16} />
    </button>
  );
};

export default BackToTop;
