import { useState } from "react";
import useGlassPreferences, { type GlassWallpaper } from "@/lib/glassPreferences";
import { getBrandLogoEdition } from "@/lib/brandLogos";

interface LogoProps {
  className?: string;
  /** Override the active wallpaper edition (used in wallpaper swatches and showcases). */
  wallpaperOverride?: GlassWallpaper;
  /** Frameless transparent presentation without squircle tile border. */
  bare?: boolean;
  /** Play intensified optical sheen sweep. */
  animateDraw?: boolean;
}

/**
 * Zenkai (全開) Adaptive 3D Sculpted Z Brand Mark.
 *
 * Automatically adapts its bespoke studio 3D material finish to match the active
 * wallpaper — Liquid Chrome (Obsidian), Frosted Pearl (Harmony), Dichroic Prism,
 * Abyssal Sea-Glass (Tide), Amethyst Metal (Dusk), and Rose Quartz (Sakura).
 */
export default function Logo({
  className = "h-9 w-9",
  wallpaperOverride,
  bare = false,
  animateDraw = false,
}: LogoProps) {
  const activeWallpaper = useGlassPreferences((s) => s.wallpaper);
  const wallpaper = wallpaperOverride ?? activeWallpaper;
  const edition = getBrandLogoEdition(wallpaper);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const broken = failedSrc === edition.image;

  return (
    <span
      role="img"
      aria-label={`Zenkai (${edition.editionName})`}
      className={`zenkai-logo relative inline-flex shrink-0 items-center justify-center overflow-hidden select-none ${
        bare
          ? "rounded-[24%]"
          : "rounded-[26%] shadow-[0_6px_18px_-6px_rgba(0,0,0,0.68),inset_0_0_0_1px_rgba(255,255,255,0.26)]"
      } ${animateDraw ? "zenkai-logo--draw" : ""} ${className}`}
      style={{
        backgroundColor: edition.themeColor,
      }}
    >
      {broken ? (
        <svg viewBox="0 0 64 64" className="h-full w-full" aria-hidden="true">
          <rect width="64" height="64" fill={edition.themeColor} />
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
          key={edition.id}
          src={edition.image}
          alt=""
          aria-hidden="true"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(edition.image)}
          className="h-full w-full scale-[1.06] object-cover transition-transform duration-300"
        />
      )}

      {/* Subtle optical specular sheen sweep across the 3D surface */}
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
