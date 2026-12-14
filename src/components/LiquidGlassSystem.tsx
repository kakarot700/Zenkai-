import { useLayoutEffect, useRef } from "react";
import useGlassPreferences from "@/lib/glassPreferences";
import usePlayerSettings from "@/lib/playerSettings";
import { mountLiquidOptics } from "@/lib/liquidOptics";
import { getBrandLogoEdition } from "@/lib/brandLogos";

/** One shared material system for routes, controls, favicon, and transient UI. */
export default function LiquidGlassSystem() {
  const defsRef = useRef<SVGDefsElement>(null);
  const tint = useGlassPreferences((s) => s.tint);
  const optics = useGlassPreferences((s) => s.optics);
  const wallpaper = useGlassPreferences((s) => s.wallpaper);
  const liteGlass = usePlayerSettings((s) => s.performance.liteGlass);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const transparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
    const contrast = window.matchMedia("(prefers-contrast: more)");
    const forcedColors = window.matchMedia("(forced-colors: active)");
    const edition = getBrandLogoEdition(wallpaper);

    const apply = () => {
      const effectiveTint =
        transparency.matches || forcedColors.matches
          ? 1
          : Math.max(tint / 100, contrast.matches ? 0.85 : 0);
      root.style.setProperty("--liquid-tint", String(effectiveTint));
      root.style.setProperty("--liquid-blur", liteGlass ? "0px" : `${1.5 + effectiveTint * 8}px`);
      root.style.setProperty(
        "--liquid-fallback-blur",
        liteGlass ? "4px" : `${12 + effectiveTint * 12}px`
      );
      root.style.setProperty("--brand-dot", edition.wordmarkDot);
      root.dataset.glassOptics =
        optics && !liteGlass && !transparency.matches && !contrast.matches && !forcedColors.matches
          ? "on"
          : "off";
      root.dataset.liteGlass = liteGlass ? "on" : "off";
      root.dataset.wallpaper = wallpaper;
      root.dataset.reducedTransparency = String(transparency.matches);

      // Sync browser tab favicon & theme-color dynamically to the active wallpaper edition
      const iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (iconLink && iconLink.getAttribute("href") !== edition.favicon) {
        iconLink.setAttribute("href", edition.favicon);
        iconLink.setAttribute("type", "image/png");
      }
      const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (themeMeta && themeMeta.getAttribute("content") !== edition.themeColor) {
        themeMeta.setAttribute("content", edition.themeColor);
      }
    };
    apply();
    transparency.addEventListener("change", apply);
    contrast.addEventListener("change", apply);
    forcedColors.addEventListener("change", apply);
    return () => {
      transparency.removeEventListener("change", apply);
      contrast.removeEventListener("change", apply);
      forcedColors.removeEventListener("change", apply);
    };
  }, [tint, optics, wallpaper, liteGlass]);

  useLayoutEffect(() => {
    if (!defsRef.current) return;
    return mountLiquidOptics(defsRef.current);
  }, []);

  return (
    <svg className="liquid-filter-defs" aria-hidden="true" focusable="false" width="0" height="0">
      <defs ref={defsRef} />
    </svg>
  );
}
