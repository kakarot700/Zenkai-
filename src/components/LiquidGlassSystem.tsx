import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useGlassPreferences from "@/lib/glassPreferences";
import { mountLiquidOptics } from "@/lib/liquidOptics";
import { mountAnimationGovernor } from "@/lib/animationGovernor";
import { BRAND_LOGO } from "@/lib/brandLogos";
import { useResolvedGraphicsState } from "@/hooks/useGraphicsState";
import {
  bakeWallpaperGlassTexture,
  mountGlassWindowSystem,
  type BakedWallpaperResult,
} from "@/lib/wallpaperBlurBake";
import liquidTideUrl from "@/assets/liquid-tide.svg";
import {
  getCachedCustomWallpapers,
  loadCustomWallpapers,
  resolveActiveWallpaper,
  subscribeCustomWallpapers,
  type CustomWallpaperItem,
} from "@/lib/customWallpaper";

function isAndroidRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/i.test(navigator.userAgent || "");
}

/** One shared material system for routes, controls, favicon, and transient UI. */
export default function LiquidGlassSystem() {
  const defsRef = useRef<SVGDefsElement>(null);
  const tint = useGlassPreferences((s) => s.tint);
  const wallpaper = useGlassPreferences((s) => s.wallpaper);
  const customWallpaperActive = useGlassPreferences((s) => s.customWallpaperActive);
  const customWallpaperId = useGlassPreferences((s) => s.customWallpaperId);
  const customWallpaperDim = useGlassPreferences((s) => s.customWallpaperDim);
  const graphics = useResolvedGraphicsState();

  const [customPhotos, setCustomPhotos] = useState<CustomWallpaperItem[]>(
    getCachedCustomWallpapers
  );
  const [viewportKey, setViewportKey] = useState(() =>
    typeof window !== "undefined"
      ? `${Math.round(window.innerWidth / 32) * 32}x${Math.round(window.innerHeight / 32) * 32}`
      : "390x844"
  );

  useEffect(() => {
    const unsub = subscribeCustomWallpapers(setCustomPhotos);
    if (customWallpaperActive && getCachedCustomWallpapers().length === 0) {
      void loadCustomWallpapers().then(setCustomPhotos);
    }
    return unsub;
  }, [customWallpaperActive]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let timer = 0;
    const onResize = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        const next = `${Math.round(window.innerWidth / 32) * 32}x${Math.round(window.innerHeight / 32) * 32}`;
        setViewportKey((prev) => (prev === next ? prev : next));
      }, 160);
    };
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const activeCustomPhoto = customWallpaperActive
    ? resolveActiveWallpaper(customPhotos, customWallpaperId)
    : null;
  const customPhotoUrl = activeCustomPhoto?.url ?? null;

  useLayoutEffect(() => {
    const root = document.documentElement;
    const { reducedTransparency, contrastMore, forcedColors } = graphics.accessibility;
    const android = isAndroidRuntime();

    const effectiveTint =
      reducedTransparency || forcedColors
        ? 1
        : Math.max(tint / 100, contrastMore ? 0.85 : 0);

    // Always preserve real backdrop-filter blur on every device (never 0px fake glass).
    // Cap Android effective blur at 10–12px so Skia's 3×sigma readback margin stays bounded.
    const liveBlurPx = graphics.liteActive
      ? 1.5 + effectiveTint * 4
      : 1.5 + effectiveTint * 8;
    const fallbackBlurPx = android
      ? Math.min(12, Math.round(10 + effectiveTint * 2))
      : graphics.liteActive
        ? 12 + effectiveTint * 2
        : 12 + effectiveTint * 12;

    root.style.setProperty("--liquid-tint", String(effectiveTint));
    root.style.setProperty("--liquid-blur", `${liveBlurPx}px`);
    root.style.setProperty("--liquid-fallback-blur", `${fallbackBlurPx}px`);
    root.style.setProperty("--brand-dot", BRAND_LOGO.wordmarkDot);
    root.dataset.graphicsTier = graphics.tier;
    delete root.dataset.glassMode;
    root.dataset.glassOptics = graphics.opticsActive ? "on" : "off";
    root.dataset.glassEngine = graphics.opticsActive ? "refractive" : "layered";
    root.dataset.liteGlass = graphics.liteActive ? "on" : "off";
    root.dataset.wallpaper = wallpaper;
    root.dataset.reducedTransparency = String(reducedTransparency);

    // Keep the browser tab favicon pinned to Zenkai's unified Obsidian 3D Z logo
    const iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (iconLink && iconLink.getAttribute("href") !== BRAND_LOGO.favicon) {
      iconLink.setAttribute("href", BRAND_LOGO.favicon);
      iconLink.setAttribute("type", "image/png");
    }
    const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeMeta && themeMeta.getAttribute("content") !== BRAND_LOGO.themeColor) {
      themeMeta.setAttribute("content", BRAND_LOGO.themeColor);
    }
  }, [
    tint,
    wallpaper,
    graphics.tier,
    graphics.liteActive,
    graphics.opticsActive,
    graphics.accessibility,
  ]);

  useEffect(() => mountAnimationGovernor(), []);

  // Bake shared 1/4-res pre-blurred wallpaper PNG Blob URL once per wallpaper/viewport change
  // and mount the Glass Window layer on scrolling cards + sub-res .bf-clip on lite chrome.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    let baked: BakedWallpaperResult | null = null;
    let unmountWindow: (() => void) | null = null;

    const blurPx = graphics.liteActive ? 12 : 12 + (tint / 100) * 6;
    void bakeWallpaperGlassTexture({
      wallpaper,
      viewportWidth: window.innerWidth || 390,
      viewportHeight: window.innerHeight || 844,
      blurPx,
      customPhotoUrl,
      customPhotoDim: customWallpaperDim,
      tideAssetUrl: liquidTideUrl,
    }).then((result) => {
      if (!alive) {
        if (result?.isBlobUrl) URL.revokeObjectURL(result.url);
        return;
      }
      baked = result;
      if (result) {
        unmountWindow = mountGlassWindowSystem({
          blobUrl: result.url,
          liteActive: graphics.liteActive,
          disabled: graphics.solidAccessibility,
        });
      }
    });

    return () => {
      alive = false;
      unmountWindow?.();
      unmountWindow = null;
      if (baked?.isBlobUrl) {
        URL.revokeObjectURL(baked.url);
      }
    };
  }, [
    wallpaper,
    customPhotoUrl,
    customWallpaperDim,
    viewportKey,
    graphics.liteActive,
    graphics.solidAccessibility,
    tint,
  ]);

  useLayoutEffect(() => {
    if (!defsRef.current || !graphics.opticsActive) {
      document.documentElement.dataset.glassEngine = "layered";
      return;
    }
    return mountLiquidOptics(defsRef.current);
  }, [graphics.opticsActive]);

  return (
    <svg className="liquid-filter-defs" aria-hidden="true" focusable="false" width="0" height="0">
      <defs ref={defsRef} />
    </svg>
  );
}
