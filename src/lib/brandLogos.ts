import obsidianLogo from "@/assets/images/zenkai_logo_obsidian_1797161398315.jpg";
import harmonyLogo from "@/assets/images/zenkai_logo_harmony_1797161394650.jpg";
import prismLogo from "@/assets/images/zenkai_logo_prism_1797161398147.jpg";
import tideLogo from "@/assets/images/zenkai_logo_tide_1797161396469.jpg";
import duskLogo from "@/assets/images/zenkai_logo_dusk_1797161405179.jpg";
import sakuraLogo from "@/assets/images/zenkai_logo_sakura_1797161399373.jpg";
import type { GlassWallpaper } from "@/lib/glassPreferences";

export interface BrandLogoEdition {
  id: GlassWallpaper;
  editionName: string;
  image: string;
  favicon: string;
  themeColor: string;
  /** Ambient backdrop behind the 3D emblem during the launch intro. */
  stageBackground: string;
  /** Primary optical dispersion highlight color during sheen/intro sweep. */
  accentPrimary: string;
  /** Secondary counter-dispersion highlight color. */
  accentSecondary: string;
  /** Dot color in `zenkai.` wordmark. */
  wordmarkDot: string;
  /** Whether the logo tile sits on a bright pastel backdrop. */
  lightBackdrop: boolean;
}

export const BRAND_LOGOS: Record<GlassWallpaper, BrandLogoEdition> = {
  obsidian: {
    id: "obsidian",
    editionName: "Liquid Chrome",
    image: obsidianLogo,
    favicon: "/logos/icon-obsidian.png",
    themeColor: "#04050a",
    stageBackground: "#000000",
    accentPrimary: "#3b82f6",
    accentSecondary: "#ff7b1c",
    wordmarkDot: "#78a8ff",
    lightBackdrop: false,
  },
  harmony: {
    id: "harmony",
    editionName: "Frosted Pearl",
    image: harmonyLogo,
    favicon: "/logos/icon-harmony.png",
    themeColor: "#355db8",
    stageBackground:
      "radial-gradient(circle at 28% 24%, rgba(168, 224, 255, 0.34), transparent 56%), radial-gradient(circle at 74% 76%, rgba(182, 245, 224, 0.28), transparent 54%), linear-gradient(155deg, #0b1630 0%, #101f44 50%, #091326 100%)",
    accentPrimary: "#93e5ff",
    accentSecondary: "#c4b5fd",
    wordmarkDot: "#8be4ff",
    lightBackdrop: true,
  },
  prism: {
    id: "prism",
    editionName: "Dichroic Prism",
    image: prismLogo,
    favicon: "/logos/icon-prism.png",
    themeColor: "#141d4a",
    stageBackground:
      "radial-gradient(circle at 30% 25%, rgba(56, 189, 248, 0.24), transparent 54%), radial-gradient(circle at 72% 74%, rgba(192, 132, 252, 0.22), transparent 54%), #050817",
    accentPrimary: "#38bdf8",
    accentSecondary: "#c084fc",
    wordmarkDot: "#67e8f9",
    lightBackdrop: false,
  },
  tide: {
    id: "tide",
    editionName: "Abyssal Glass",
    image: tideLogo,
    favicon: "/logos/icon-tide.png",
    themeColor: "#0c2233",
    stageBackground:
      "radial-gradient(circle at 35% 30%, rgba(56, 152, 178, 0.22), transparent 56%), radial-gradient(circle at 72% 72%, rgba(217, 167, 140, 0.16), transparent 52%), #050e16",
    accentPrimary: "#5eead4",
    accentSecondary: "#e6bfa0",
    wordmarkDot: "#7ad7e4",
    lightBackdrop: false,
  },
  dusk: {
    id: "dusk",
    editionName: "Amethyst Metal",
    image: duskLogo,
    favicon: "/logos/icon-dusk.png",
    themeColor: "#161c33",
    stageBackground:
      "radial-gradient(circle at 28% 26%, rgba(129, 140, 248, 0.22), transparent 54%), radial-gradient(circle at 76% 74%, rgba(217, 152, 168, 0.18), transparent 54%), #090b16",
    accentPrimary: "#a78bfa",
    accentSecondary: "#f0ab9b",
    wordmarkDot: "#c4b5fd",
    lightBackdrop: false,
  },
  sakura: {
    id: "sakura",
    editionName: "Rose Quartz",
    image: sakuraLogo,
    favicon: "/logos/icon-sakura.png",
    themeColor: "#26183b",
    stageBackground:
      "radial-gradient(circle at 28% 24%, rgba(196, 140, 240, 0.26), transparent 54%), radial-gradient(circle at 74% 76%, rgba(251, 182, 154, 0.22), transparent 54%), #100918",
    accentPrimary: "#f9a8d4",
    accentSecondary: "#fdba74",
    wordmarkDot: "#f9b4cb",
    lightBackdrop: true,
  },
};

export function getBrandLogoEdition(wallpaper: GlassWallpaper): BrandLogoEdition {
  return BRAND_LOGOS[wallpaper] ?? BRAND_LOGOS.obsidian;
}
