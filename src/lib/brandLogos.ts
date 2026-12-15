import obsidianLogo from "@/assets/images/zenkai_logo_obsidian_1797161398315.jpg";
import type { GlassWallpaper } from "@/lib/glassPreferences";

export interface BrandLogoEdition {
  id: "obsidian";
  editionName: string;
  image: string;
  favicon: string;
  themeColor: string;
  /** Pure obsidian backdrop behind the 3D emblem during the launch intro. */
  stageBackground: string;
  /** Primary sapphire refraction highlight color during sheen/intro sweep. */
  accentPrimary: string;
  /** Secondary molten amber counter-dispersion highlight color. */
  accentSecondary: string;
  /** Dot color in `zenkai.` wordmark. */
  wordmarkDot: string;
}

/**
 * Zenkai's single authoritative brand emblem: the sculpted 3D Liquid-Chrome
 * Obsidian `Z` with sapphire-blue and molten-amber edge dispersion.
 */
export const BRAND_LOGO: BrandLogoEdition = {
  id: "obsidian",
  editionName: "Liquid Chrome",
  image: obsidianLogo,
  favicon: "/logos/icon-obsidian.png",
  themeColor: "#000000",
  stageBackground: "#000000",
  accentPrimary: "#3b82f6",
  accentSecondary: "#ff7b1c",
  wordmarkDot: "#78a8ff",
};

/** Always returns the unified Obsidian 3D Liquid Chrome emblem regardless of backdrop. */
export function getBrandLogoEdition(_wallpaper?: GlassWallpaper): BrandLogoEdition {
  return BRAND_LOGO;
}
