import { useState } from "react";
import { BRAND_LOGO } from "@/lib/brandLogos";

interface LogoProps {
  className?: string;
  /** Frameless transparent presentation without squircle tile border. */
  bare?: boolean;
  /** Play intensified optical sheen sweep. */
  animateDraw?: boolean;
}

/**
 * Zenkai (全開) Unified 3D Liquid-Chrome Obsidian Z Brand Mark.
 */
export default function Logo({
  className = "h-9 w-9",
  bare = false,
  animateDraw = false,
}: LogoProps) {
  const [failed, setFailed] = useState(false);

  return (
    <span
      role="img"
      aria-label="Zenkai"
      className={`zenkai-logo relative inline-flex shrink-0 items-center justify-center overflow-hidden bg-black select-none ${
        bare
          ? "rounded-[24%]"
          : "rounded-[26%] shadow-[0_6px_18px_-6px_rgba(0,0,0,0.78),inset_0_0_0_1px_rgba(255,255,255,0.22)]"
      } ${animateDraw ? "zenkai-logo--draw" : ""} ${className}`}
    >
      {failed ? (
        <svg viewBox="0 0 64 64" className="h-full w-full" aria-hidden="true">
          <rect width="64" height="64" fill="#000000" />
          <path
            d="M16 17H48L24.5 47H48"
            fill="none"
            stroke="#ffffff"
            strokeWidth="6.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <img
          src={BRAND_LOGO.image}
          alt=""
          aria-hidden="true"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full scale-[1.08] object-cover transition-transform duration-300"
        />
      )}

      {/* Subtle optical specular sheen sweep across the 3D chrome surface */}
      <span
        aria-hidden="true"
        className="zenkai-logo__sheen-layer pointer-events-none absolute inset-0"
      />
      {!bare && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-[26%] ring-1 ring-inset ring-white/20"
        />
      )}
    </span>
  );
}
