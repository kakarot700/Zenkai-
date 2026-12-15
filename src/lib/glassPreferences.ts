import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deviceJSONStorage } from "@/lib/deviceStorage";

export type GlassWallpaper =
  | "tide"
  | "harmony"
  | "prism"
  | "obsidian"
  | "dusk"
  | "sakura";

export interface WallpaperOption {
  id: GlassWallpaper;
  label: string;
  tagline: string;
  /** Preview gradient for swatch buttons and brand showcase. */
  swatch: string;
}

export const WALLPAPER_OPTIONS: readonly WallpaperOption[] = [
  {
    id: "harmony",
    label: "Harmony",
    tagline: "Airy sky, cyan & mint aura",
    swatch:
      "radial-gradient(circle at 20% 20%, #a5e6ff, transparent 58%), radial-gradient(circle at 82% 78%, #b9f5dd, transparent 55%), linear-gradient(135deg, #4b79cf 0%, #6f9cf5 48%, #9aa6ff 100%)",
  },
  {
    id: "prism",
    label: "Prism",
    tagline: "Iridescent indigo & aqua mesh",
    swatch:
      "radial-gradient(circle at 18% 24%, #38bdf8, transparent 55%), radial-gradient(circle at 82% 20%, #c084fc, transparent 56%), radial-gradient(circle at 60% 88%, #5eead4, transparent 52%), linear-gradient(145deg, #1b2254 0%, #3730a3 55%, #1d3557 100%)",
  },
  {
    id: "obsidian",
    label: "Obsidian",
    tagline: "Liquid chrome cobalt & amber",
    swatch:
      "radial-gradient(circle at 24% 26%, rgba(59,130,246,0.72), transparent 52%), radial-gradient(circle at 78% 76%, rgba(255,112,24,0.68), transparent 50%), linear-gradient(145deg, #04050a 0%, #0d1222 54%, #09070d 100%)",
  },
  {
    id: "tide",
    label: "Tide",
    tagline: "Signature ocean glass",
    swatch:
      "linear-gradient(140deg, #102a46 0%, #245a73 45%, #5f7a96 72%, #d9a78c 100%)",
  },
  {
    id: "dusk",
    label: "Dusk",
    tagline: "Sapphire & twilight plum",
    swatch: "linear-gradient(145deg, #172947, #685775 60%, #a97c77)",
  },
  {
    id: "sakura",
    label: "Sakura",
    tagline: "Velvet lilac & warm peach",
    swatch:
      "radial-gradient(circle at 22% 20%, #a78bfa, transparent 56%), radial-gradient(circle at 82% 80%, #f7b892, transparent 55%), linear-gradient(145deg, #1a1536 0%, #4c2d6e 52%, #9a4f78 100%)",
  },
] as const;

const VALID_WALLPAPERS = new Set<string>(WALLPAPER_OPTIONS.map((w) => w.id));

export function isGlassWallpaper(value: unknown): value is GlassWallpaper {
  return typeof value === "string" && VALID_WALLPAPERS.has(value);
}

interface GlassPreferences {
  /** 0 = ultra clear, 100 = fully tinted. Content surfaces are unaffected. */
  tint: number;
  optics: boolean;
  wallpaper: GlassWallpaper;
  /** Whether a user-uploaded custom photo is active as the main wallpaper. */
  customWallpaperActive: boolean;
  /** Selected custom wallpaper ID (from the up-to-5 photo gallery). */
  customWallpaperId: string | null;
  /** Friendly name of the uploaded photo. */
  customWallpaperName: string | null;
  /** Dark scrim opacity (0..75%) over custom photo so Liquid Glass text stays crisp. */
  customWallpaperDim: number;
  setTint: (tint: number) => void;
  setOptics: (optics: boolean) => void;
  setWallpaper: (wallpaper: GlassWallpaper) => void;
  setCustomWallpaperActive: (
    active: boolean,
    name?: string | null,
    id?: string | null
  ) => void;
  setCustomWallpaperDim: (dim: number) => void;
  reset: () => void;
}

export const GLASS_DEFAULTS = {
  tint: 0,
  optics: true,
  wallpaper: "dusk" as GlassWallpaper,
  customWallpaperActive: false,
  customWallpaperId: null as string | null,
  customWallpaperName: null as string | null,
  customWallpaperDim: 28,
};

const useGlassPreferences = create<GlassPreferences>()(
  persist(
    (set) => ({
      ...GLASS_DEFAULTS,
      setTint: (tint) =>
        set({ tint: Math.min(100, Math.max(0, Math.round(tint))) }),
      setOptics: (optics) => set({ optics }),
      setWallpaper: (wallpaper) =>
        set({
          wallpaper: isGlassWallpaper(wallpaper) ? wallpaper : GLASS_DEFAULTS.wallpaper,
          customWallpaperActive: false,
        }),
      setCustomWallpaperActive: (active, name, id) =>
        set((state) => ({
          customWallpaperActive: active,
          customWallpaperName: name !== undefined ? name : state.customWallpaperName,
          customWallpaperId: id !== undefined ? id : state.customWallpaperId,
        })),
      setCustomWallpaperDim: (dim) =>
        set({ customWallpaperDim: Math.min(75, Math.max(0, Math.round(dim))) }),
      reset: () => set(GLASS_DEFAULTS),
    }),
    {
      storage: deviceJSONStorage(),
      name: "otaku-liquid-glass",
      version: 4,
      migrate: (persistedState: unknown, version: number) => {
        const value = (persistedState ?? {}) as Partial<GlassPreferences>;
        if (version < 4) {
          const wasOldDefaultTint = value.tint === undefined || value.tint === 35;
          const wasOldDefaultWallpaper =
            (value.wallpaper === undefined || value.wallpaper === "tide") &&
            !value.customWallpaperActive;
          return {
            ...value,
            tint: wasOldDefaultTint ? GLASS_DEFAULTS.tint : value.tint,
            wallpaper: wasOldDefaultWallpaper ? GLASS_DEFAULTS.wallpaper : value.wallpaper,
          };
        }
        return value;
      },
      // Treat browser storage as untrusted, including data from older experiments.
      merge: (saved, current) => {
        const value = (saved ?? {}) as Partial<GlassPreferences>;
        return {
          ...current,
          tint:
            typeof value.tint === "number" && Number.isFinite(value.tint)
              ? Math.min(100, Math.max(0, value.tint))
              : GLASS_DEFAULTS.tint,
          optics:
            typeof value.optics === "boolean"
              ? value.optics
              : GLASS_DEFAULTS.optics,
          wallpaper: isGlassWallpaper(value.wallpaper)
            ? value.wallpaper
            : GLASS_DEFAULTS.wallpaper,
          customWallpaperActive:
            typeof value.customWallpaperActive === "boolean"
              ? value.customWallpaperActive
              : GLASS_DEFAULTS.customWallpaperActive,
          customWallpaperId:
            typeof value.customWallpaperId === "string" && value.customWallpaperId.trim()
              ? value.customWallpaperId.slice(0, 80)
              : GLASS_DEFAULTS.customWallpaperId,
          customWallpaperName:
            typeof value.customWallpaperName === "string" && value.customWallpaperName.trim()
              ? value.customWallpaperName.slice(0, 60)
              : GLASS_DEFAULTS.customWallpaperName,
          customWallpaperDim:
            typeof value.customWallpaperDim === "number" && Number.isFinite(value.customWallpaperDim)
              ? Math.min(75, Math.max(0, Math.round(value.customWallpaperDim)))
              : GLASS_DEFAULTS.customWallpaperDim,
        };
      },
    }
  )
);

export default useGlassPreferences;
